import http from '@/api/http';

export interface RegisterResponse {
    complete: boolean;
    intended?: string;
}

export interface RegisterData {
    email: string;
    username: string;
    first_name: string;
    last_name: string;
    password: string;
    turnstileToken?: string | null;
}

export default ({
    email,
    username,
    first_name,
    last_name,
    password,
    turnstileToken,
}: RegisterData): Promise<RegisterResponse> => {
    return new Promise((resolve, reject) => {
        http.get('/sanctum/csrf-cookie')
            .then(() =>
                http.post('/auth/register', {
                    email,
                    username,
                    first_name,
                    last_name,
                    password,
                    'cf-turnstile-response': turnstileToken || undefined,
                })
            )
            .then((response) => {
                if (!(response.data instanceof Object)) {
                    return reject(new Error('An error occurred while processing the registration request.'));
                }

                return resolve({
                    complete: Boolean(response.data.data?.complete),
                    intended: response.data.data?.intended || '/',
                });
            })
            .catch(reject);
    });
};
